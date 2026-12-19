import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { idbDel, idbGet, idbKeys, idbSet } from './idb.js'
import { setTokens } from './auth/tokenStore.js'
import { enqueue } from './queue.js'
import { createSyncEngine } from './engine.js'
import { readLocalSnapshot, saveLocalReplica } from './localReplica.js'
import { mdTableCodec } from './codecs/mdTable.js'
import { mergeReviewRecords, reviewRecords, recordDigest } from '../../docs-core/src/reviewRecords.js'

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

async function barrier(mode, paths = [], { sourceKey = 's1', legacySeeds, localDocs } = {}) {
  let work
  let reply
  events.get('message')({
    data: { type: 'docs-barrier', provider: { id: 'onedrive' }, mode, paths, sourceKey, legacySeeds, localDocs },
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

async function bindForTest(sourceKey = 's1', names = []) {
  await idbSet('meta', `docs-binding:${sourceKey}`, await recordDigest('account-a'))
  for (const name of names) await idbSet('meta', `docs-owner:${name}`, sourceKey)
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clouds.clear()
})

describe('actual service worker: device + OneDrive + Google Drive', () => {
  it('does not mirror private Docs migration backups into other sync targets', async () => {
    const name = 'docs-backup-20261218T120000Z-task609.sync.json'
    clouds.get('onedrive').files.set(name, 'backup snapshot')
    await cycle()
    await cycle()
    expect((await readLocalSnapshot(name)).content).toBeNull()
    expect(clouds.get('google-drive').files.has(name)).toBe(false)
  })

  it('continues pulling unrelated files when a Docs conflict blocks a push', async () => {
    const cloud = clouds.get('onedrive')
    cloud.files.set('docs/index.json', 'remote index')
    cloud.files.set('note.md', 'remote note')
    await saveLocalReplica('docs/index.json', 'local index')
    await enqueue('docs/index.json')
    await cycle(['onedrive'])
    expect((await readLocalSnapshot('note.md')).content).toBe('remote note')
    expect(cloud.files.get('docs/index.json')).toBe('remote index')
    expect(statuses.at(-1).providers.onedrive).toMatchObject({ state: 'error' })
  })

  it('preserves both stale local and remote Docs comments in immutable records', async () => {
    const name = 'docs/d-abcdef/review.json'
    await bindForTest('s1', [name])
    const cloud = clouds.get('onedrive')
    const makeReview = id => JSON.stringify({
      version: 1, readRev: 1,
      reviews: { [`rv_${id}`]: { submittedAt: '2026-12-19T00:00:00.000Z', rev: 1 } },
      comments: { [`c_${id}`]: { rev: 1, anchor: { block: 'b1', quote: 'Example' }, intent: 'note', body: id, createdAt: '2026-12-19T00:00:00.000Z', reviewId: `rv_${id}`, status: 'open', clock: 1 } },
    })

    cloud.files.set(name, makeReview('remote'))
    await idbSet('meta', `mtime:onedrive:${name}`, 1)
    await saveLocalReplica(name, makeReview('local'))
    await enqueue(name)
    await cycle(['onedrive'])
    expect(cloud.files.get(name)).toBe(makeReview('remote'))
    const records = [...cloud.files].filter(([path]) => path.includes('/review-record-'))
      .map(([path, content]) => ({ name: path.split('/').at(-1), content }))
    const review = await mergeReviewRecords(cloud.files.get(name), records)
    expect(Object.keys(review.comments).sort()).toEqual(['c_local', 'c_remote'])
    cloud.files.set(name, makeReview('local'))
    const afterStaleWrite = await mergeReviewRecords(cloud.files.get(name), records)
    expect(Object.keys(afterStaleWrite.comments).sort()).toEqual(['c_local', 'c_remote'])
  })

  it('must refuse to import account A cached comments after reconnecting account B under the same source ID', async () => {
    const name = 'docs/d-abcdef/review.json'
    const review = JSON.stringify({
      version: 1, readRev: 1,
      reviews: { rv_a: { submittedAt: '2026-12-19T00:00:00.000Z', rev: 1 } },
      comments: { c_a: { rev: 1, anchor: { block: 'b1', quote: 'Private' }, intent: 'note', body: 'Account A only', createdAt: '2026-12-19T00:00:00.000Z', reviewId: 'rv_a', status: 'open', clock: 1 } },
    })
    clouds.get('onedrive').files.set(name, review)
    expect(await barrier('pull')).toMatchObject({ ok: true })
    await saveLocalReplica(name, review, { sourceKey: 's1' })
    clouds.set('onedrive', { account: 'account-b', files: new Map(), writes: [], error: null, onRead: null })
    const result = await barrier('pull', [], { sourceKey: 's1', legacySeeds: { [name]: review } })
    expect([...clouds.get('onedrive').files.keys()]).toEqual([])
    expect(result.ok).toBe(false)
  })

  it('refuses an unknown-provenance cache without importing or overwriting it', async () => {
    const name = 'docs/index.json'
    const old = 'unverified local cache'
    await saveLocalReplica(name, old)
    clouds.get('onedrive').files.set(name, 'different remote cache')
    const result = await barrier('pull', [], { localDocs: [name] })
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/unknown account ownership/) })
    expect((await readLocalSnapshot(name)).content).toBe(old)
    expect(clouds.get('onedrive').writes).toEqual([])
    expect(await idbGet('meta', 'docs-binding:s1')).toBeUndefined()
  })

  it('does not import cached A reviews through background sync after switching to B', async () => {
    const name = 'docs/d-abcdef/review.json'
    const review = JSON.stringify({
      version: 1, readRev: 1,
      reviews: { rv_a: { submittedAt: '2026-12-19T00:00:00.000Z', rev: 1 } },
      comments: { c_a: { rev: 1, anchor: { block: 'b1', quote: 'Private' }, intent: 'note', body: 'Account A only', createdAt: '2026-12-19T00:00:00.000Z', reviewId: 'rv_a', status: 'open', clock: 1 } },
    })
    expect(await barrier('pull')).toMatchObject({ ok: true })
    await saveLocalReplica(name, review, { sourceKey: 's1' })
    await enqueue(name)
    const b = { account: 'account-b', files: new Map([['note.md', 'B note']]), writes: [], error: null }
    clouds.set('onedrive', b)
    await cycle(['onedrive'])
    expect([...b.files.keys()]).toEqual(['note.md'])
    expect((await readLocalSnapshot(name)).content).toBe(review)
    expect((await readLocalSnapshot('note.md')).content).toBe('B note')
    expect(statuses.at(-1).providers.onedrive).toMatchObject({ state: 'error' })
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
    expect(a.writes.some(path => path.includes('/review-record-'))).toBe(true)
  })

  it('acknowledges a Docs pull only after the remote content reaches the mirror', async () => {
    const cloud = clouds.get('onedrive')
    cloud.files.set('docs/index.json', 'new index')
    await bindForTest('s1', ['docs/index.json'])
    await saveLocalReplica('docs/index.json', 'old index', { sourceKey: 's1' })
    const result = await barrier('pull')
    expect(result).toMatchObject({ ok: true, changed: ['docs/index.json'] })
    expect((await readLocalSnapshot('docs/index.json')).content).toBe('new index')
  })

  it('resolves the engine barrier only after applying the mirror to the active store', async () => {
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
    await bindForTest('s1', ['docs/index.json'])
    const engine = createSyncEngine({ localAdapter: local, providers: [{ id: 'onedrive' }], deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    clouds.get('onedrive').files.set('docs/index.json', 'new index')
    let release, entered
    const writing = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    local.writeFile = async (name, content) => { entered(); await blocked; local.files.set(name, content) }
    let settled = false
    const pulling = engine.docsBarrier('onedrive', 'pull').then(value => { settled = true; return value })
    await writing
    expect(settled).toBe(false)
    release()
    await pulling
    expect(local.files.get('docs/index.json')).toBe('new index')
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
    await bindForTest('source-a', ['docs/index.json'])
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
    cloud.files.set('docs/index.json', 'new account A index')
    let release, entered
    const reading = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    cloud.onRead = async () => { entered(); await blocked }
    const pulling = engine.docsBarrier('onedrive', 'pull')
    await reading
    active = b
    release()
    await expect(pulling).rejects.toThrow('storage source changed')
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
    cloud.files.set('docs/index.json', 'remote index')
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
    const review = JSON.stringify({ version: 1, readRev: 1, comments: {}, reviews: {} })
    const [record] = await reviewRecords(review)
    const name = `docs/d-abcdef/${record.name}`
    await bindForTest('s1')
    await saveLocalReplica(name, record.content, { sourceKey: 's1' })
    expect(await barrier('push', [name])).toMatchObject({ ok: true })
    expect(clouds.get('onedrive').files.get(name)).toBe(record.content)
    await saveLocalReplica(name, 'invalid')
    expect(await barrier('push', [name])).toMatchObject({ ok: false })
    expect(clouds.get('onedrive').files.get(name)).toBe(record.content)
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
