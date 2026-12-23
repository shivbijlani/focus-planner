import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { idbDel, idbGet, idbKeys, idbSet } from './idb.js'
import { setTokens } from './auth/tokenStore.js'
import { enqueue } from './queue.js'
import { createSyncEngine } from './engine.js'
import { readLocalSnapshot, saveLocalReplica } from './localReplica.js'
import { mdTableCodec } from './codecs/mdTable.js'
import { quickXorHash } from './contentHash.js'

const clouds = vi.hoisted(() => new Map())
const makeProvider = vi.hoisted(() => id => ({
  id,
  async listRemote() {
    const cloud = clouds.get(id)
    cloud.lists = (cloud.lists || 0) + 1
    if (cloud.listError) throw cloud.listError
    return [...cloud.files].map(([name, content]) => ({
      name,
      mtime: cloud.mtimes?.get(name) ?? 1,
      hashes: cloud.hashes ? { quickXor: quickXorHash(new TextEncoder().encode(content)) } : null,
    }))
  },
  async readRemote(_provider, name) {
    const cloud = clouds.get(id)
    cloud.reads?.push(name)
    if (cloud.onRead) await cloud.onRead(name)
    if (cloud.error) throw cloud.error
    return cloud.files.get(name) ?? null
  },
  async writeRemote(_provider, name, content) {
    const cloud = clouds.get(id)
    if (cloud.onWrite) await cloud.onWrite(name)
    cloud.writes.push(name)
    cloud.files.set(name, content)
    const mtime = Date.now()
    cloud.log?.push(`${name.split('/').pop()}|${mtime}`)
    return { mtime }
  },
  async deleteRemote(_provider, name) {
    const cloud = clouds.get(id)
    if (cloud.onDelete) await cloud.onDelete(name)
    cloud.files.delete(name)
    cloud.log?.push(`${name.split('/').pop()}|deleted`)
  },
  // Simulated delta feed, enabled per test with `cloud.log = []`.
  get probeChanges() {
    const cloud = clouds.get(id)
    if (!cloud?.log) return undefined
    return async (_provider, { deltaLink, ignore = [] } = {}) => {
      cloud.probes = (cloud.probes || 0) + 1
      if (cloud.expireDelta) return { deltaLink: null, changed: true }
      const next = `d:${cloud.log.length}`
      if (!deltaLink) return { deltaLink: next, changed: true }
      const since = cloud.log.slice(Number(deltaLink.slice(2)))
      return { deltaLink: next, changed: since.some(entry => !ignore.includes(entry)) }
    }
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

async function cycle(order = ['onedrive', 'google-drive']) {
  let work
  events.get('message')({
    data: { type: 'sync', providers: order.map(id => ({ id })), reason: 'test' },
    waitUntil: promise => { work = promise },
  })
  await work
}

function device(initial = {}) {
  const files = new Map(Object.entries(initial))
  return {
    files,
    init: async () => true,
    readFile: async name => files.get(name) ?? '',
    writeFile: async (name, content) => { files.set(name, content) },
    deleteFile: async name => { files.delete(name) },
    listFiles: async () => [...files.keys()],
  }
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
    clouds.set(id, { files: new Map(), writes: [], reads: [], error: null, onRead: null })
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
    await vi.waitFor(() => expect(statuses.filter(status => status.lastSync)).toHaveLength(2))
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
    expect(last.providers['google-drive'].pending).toBeGreaterThan(0)
    expect(last.providers.onedrive.pending).toBe(0)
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

  it('drops a file deleted from the only cloud and never re-uploads the cached copy (#875)', async () => {
    const cloud = clouds.get('onedrive')
    const kept = ['planner-completed.md', 'journal/task-1.md', 'journal/task-2.md']
    const removed = ['planner-rave.md', 'Career/research.md']
    for (const name of [...kept, ...removed]) {
      await saveLocalReplica(name, `# ${name}`, { importing: true })
      cloud.files.set(name, `# ${name}`)
      await idbSet('meta', `mtime:onedrive:${name}`, 1)
    }
    await idbSet('meta', 'seeded:onedrive', 1)
    for (const name of removed) cloud.files.delete(name)

    await cycle(['onedrive'])
    await cycle(['onedrive'])

    for (const name of removed) {
      expect(cloud.files.has(name)).toBe(false)
      expect(cloud.writes).not.toContain(name)
      expect((await readLocalSnapshot(name)).content).toBeNull()
      expect(posts).toContainEqual({ type: 'remote-update', name })
    }
    for (const name of kept) expect((await readLocalSnapshot(name)).content).toBe(`# ${name}`)
  })

  it('drains pulled files without uploading identical copies back to the same cloud', async () => {
    const cloud = clouds.get('onedrive')
    for (let i = 1; i <= 5; i++) cloud.files.set(`journal/task-${i}.md`, `# Journal ${i}`)
    await cycle(['onedrive'])
    await cycle(['onedrive'])
    expect(cloud.writes).toEqual([])
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })

    await saveLocalReplica('journal/task-1.md', '# Journal 1 edited')
    await enqueue('journal/task-1.md')
    await cycle(['onedrive'])
    expect(cloud.writes).toEqual(['journal/task-1.md'])
    expect(cloud.files.get('journal/task-1.md')).toBe('# Journal 1 edited')
  })

  it('does not copy a file deleted from one cloud back into it from the cached replica', async () => {
    const onedrive = clouds.get('onedrive')
    for (const name of ['journal/task-1.md', 'planner-rave.md']) {
      await saveLocalReplica(name, `# ${name}`, { importing: true })
      for (const id of ['onedrive', 'google-drive']) {
        clouds.get(id).files.set(name, `# ${name}`)
        await idbSet('meta', `mtime:${id}:${name}`, 1)
        await idbSet('meta', `seeded:${id}`, 1)
      }
    }
    onedrive.files.delete('planner-rave.md')
    await cycle()
    expect(onedrive.files.has('planner-rave.md')).toBe(false)
    expect((await readLocalSnapshot('planner-rave.md')).content).toBe('# planner-rave.md')
  })

  it('drops a file deleted from every connected cloud and re-uploads it to neither (#875)', async () => {
    const names = ['journal/task-1.md', 'journal/task-2.md', 'planner-rave.md']
    for (const name of names) {
      await saveLocalReplica(name, `# ${name}`, { importing: true })
      for (const id of ['onedrive', 'google-drive']) {
        clouds.get(id).files.set(name, `# ${name}`)
        await idbSet('meta', `mtime:${id}:${name}`, 1)
        await idbSet('meta', `seeded:${id}`, 1)
      }
    }
    for (const id of ['onedrive', 'google-drive']) clouds.get(id).files.delete('planner-rave.md')

    await cycle()
    await cycle()

    expect((await readLocalSnapshot('planner-rave.md')).content).toBeNull()
    expect(posts).toContainEqual({ type: 'remote-update', name: 'planner-rave.md' })
    for (const id of ['onedrive', 'google-drive']) {
      expect(clouds.get(id).files.has('planner-rave.md')).toBe(false)
      expect(clouds.get(id).writes).not.toContain('planner-rave.md')
    }
    expect((await readLocalSnapshot('journal/task-1.md')).content).toBe('# journal/task-1.md')
  })

  it('does not count or re-upload unchanged files re-queued after a pull or reload (#875)', async () => {
    const cloud = clouds.get('onedrive')
    const names = Array.from({ length: 5 }, (_, i) => `journal/task-${i}.md`)
    for (const name of names) cloud.files.set(name, `# ${name}`)

    await cycle(['onedrive'])
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })

    for (const name of names) await enqueue(name)
    await saveLocalReplica('journal/task-0.md', '# edited')
    await enqueue('journal/task-0.md')
    cloud.writes.length = 0
    await cycle(['onedrive'])

    expect(cloud.writes).toEqual(['journal/task-0.md'])
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })
    expect(await idbGet('meta', 'pending:onedrive')).toEqual([])
  })

  it('still repairs a wiped cloud that lost every tracked file', async () => {
    const cloud = clouds.get('onedrive')
    for (const name of ['journal/task-1.md', 'journal/task-2.md']) {
      await saveLocalReplica(name, `# ${name}`, { importing: true })
      await idbSet('meta', `mtime:onedrive:${name}`, 1)
    }
    await idbSet('meta', 'seeded:onedrive', 1)
    cloud.files.set('unrelated.md', 'x')
    await cycle(['onedrive'])
    expect(cloud.files.get('journal/task-1.md')).toBe('# journal/task-1.md')
    expect(cloud.files.get('journal/task-2.md')).toBe('# journal/task-2.md')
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
    // The failed provider backs off rather than retrying on every nudge.
    if (message !== 'reconnect-required') {
      expect(statuses.at(-1).providers['google-drive'].retryAt).toBeGreaterThan(Date.now())
      await cycle()
      expect(clouds.get('google-drive').writes).toEqual([])
      vi.setSystemTime(statuses.at(-1).providers['google-drive'].retryAt + 1)
    }
    await cycle()
    expect(ids(clouds.get('google-drive').files.get(PATH))).toEqual(ids(fullBoard))
    log.mockRestore()
  })
})

describe('incremental backup (#789)', () => {
  const journals = n => Array.from({ length: n }, (_, i) => `journal/task-${i}.md`)
  async function syncedWith(cloud, names) {
    for (const name of names) {
      cloud.files.set(name, `# ${name}`)
      await saveLocalReplica(name, `# ${name}`, { importing: true })
      await idbSet('meta', `mtime:onedrive:${name}`, 1)
    }
    await idbSet('meta', 'seeded:onedrive', 1)
  }

  it('uses the listing hash so files synced before checksums existed are not uploaded again', async () => {
    const cloud = clouds.get('onedrive')
    cloud.hashes = true
    const names = journals(40)
    await syncedWith(cloud, names)
    for (const name of names) await enqueue(name)
    await cycle(['onedrive'])
    expect(cloud.writes).toEqual([])
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })
  })

  it('a reload that re-queues pre-checksum files does not count or plan them as uploads (#789)', async () => {
    const cloud = clouds.get('onedrive')
    cloud.hashes = true
    const names = journals(172)
    await syncedWith(cloud, names)
    await cycle(['onedrive']) // builds the listing manifest
    for (const name of names) await idbDel('meta', `rsum:onedrive:${name}`)
    for (const name of names) await enqueue(name)
    statuses.length = 0
    await cycle(['onedrive'])
    const uploads = statuses.filter(s => s.progress?.phase === 'uploading').map(s => s.progress.total)
    expect(Math.max(0, ...uploads)).toBe(0)
    expect(cloud.writes).toEqual([])
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })
  })

  it('does not download files whose cloud timestamp moved but whose content did not', async () => {
    const cloud = clouds.get('onedrive')
    cloud.hashes = true
    const names = journals(30)
    await syncedWith(cloud, names)
    cloud.mtimes = new Map(names.map(name => [name, 5]))
    cloud.files.set('journal/task-0.md', '# changed in the cloud')
    await cycle(['onedrive'])
    expect(cloud.reads).toEqual(['journal/task-0.md'])
    expect((await readLocalSnapshot('journal/task-0.md')).content).toBe('# changed in the cloud')
    expect(await idbGet('meta', 'mtime:onedrive:journal/task-1.md')).toBe(5)
  })

  it('leaves tool output in dot-folders out of sync without deleting anything', async () => {
    const cloud = clouds.get('onedrive')
    await syncedWith(cloud, ['journal/task-1.md', '.playwright-mcp/old.log'])
    cloud.files.delete('.playwright-mcp/old.log')
    cloud.files.set('.playwright-mcp/new.log', 'tool output')
    await saveLocalReplica('.playwright-mcp/local.log', 'local tool output')
    await enqueue('.playwright-mcp/local.log')
    await cycle(['onedrive'])
    expect(cloud.reads).toEqual([])
    expect(cloud.writes).toEqual([])
    expect((await readLocalSnapshot('.playwright-mcp/old.log')).content).toBe('# .playwright-mcp/old.log')
    expect((await readLocalSnapshot('.playwright-mcp/new.log')).content).toBeNull()
    expect(await idbGet('meta', 'mtime:onedrive:.playwright-mcp/old.log')).toBeUndefined()
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })
  })

  it('backs up everything else when the cloud rejects one file, then names it as stuck', async () => {
    const cloud = clouds.get('onedrive')
    cloud.onWrite = async name => { if (name === 'journal/bad.md') throw new Error('OneDrive write failed: 400') }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const name of ['journal/bad.md', 'journal/good-1.md', 'journal/good-2.md']) {
      await saveLocalReplica(name, `# ${name}`)
      await enqueue(name)
    }
    await cycle(['onedrive'])
    expect(cloud.files.get('journal/good-1.md')).toBe('# journal/good-1.md')
    expect(cloud.files.get('journal/good-2.md')).toBe('# journal/good-2.md')
    expect(await idbGet('meta', 'pending:onedrive')).toEqual(['journal/bad.md'])
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 600_000)
      await cycle(['onedrive'])
    }
    const last = statuses.at(-1).providers.onedrive
    expect(last.state).toBe('error')
    expect(last.stuck).toEqual([{ name: 'journal/bad.md', error: 'OneDrive write failed: 400', count: 4 }])
    expect(last.error).toContain('journal/bad.md')
    expect(last.retryAt).toBeGreaterThan(Date.now())
    warn.mockRestore()
  })

  it('waits out a throttled cloud for its Retry-After unless the user asks to sync now', async () => {
    const cloud = clouds.get('onedrive')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    cloud.listError = Object.assign(new Error('OneDrive is busy (429); retrying in 120s'), { transient: true, retryAfterMs: 120_000 })
    await saveLocalReplica('journal/task-1.md', '# new')
    await enqueue('journal/task-1.md')
    await cycle(['onedrive'])
    expect(statuses.at(-1).providers.onedrive).toMatchObject({ state: 'error', retryAt: Date.now() + 120_000 })
    cloud.listError = null
    await cycle(['onedrive'])
    expect(cloud.writes).toEqual([])
    let work
    events.get('message')({ data: { type: 'sync', providers: [{ id: 'onedrive' }], reason: 'manual' }, waitUntil: p => { work = p } })
    await work
    expect(cloud.writes).toEqual(['journal/task-1.md'])
    expect(statuses.at(-1).providers.onedrive.state).toBe('synced')
    log.mockRestore()
  })

  it('restores in parallel, reports progress, and records the last successful backup', async () => {
    const cloud = clouds.get('onedrive')
    for (const name of journals(20)) cloud.files.set(name, `# ${name}`)
    let inFlight = 0
    let peak = 0
    cloud.onRead = async () => {
      peak = Math.max(peak, ++inFlight)
      await Promise.resolve()
      await Promise.resolve()
      inFlight--
    }
    await cycle(['onedrive'])
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(6)
    for (const name of journals(20)) expect((await readLocalSnapshot(name)).content).toBe(`# ${name}`)
    const progress = statuses.filter(s => s.progress).map(s => s.progress)
    expect(progress.at(-1)).toMatchObject({ provider: 'onedrive', phase: 'downloading', done: 20, total: 20 })
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', progress: null, providers: { onedrive: { lastSuccess: Date.now() } } })
  })
})

describe('remote deletion beats a stale queued upload (#875 regression, Dec 22)', () => {
  async function trackedFile(cloud, name, content) {
    cloud.files.set(name, content)
    await saveLocalReplica(name, content, { importing: true })
    await idbSet('meta', `mtime:onedrive:${name}`, 1)
  }

  it('drops a queued, unchanged file that was deleted from the cloud after it was queued', async () => {
    const cloud = clouds.get('onedrive')
    await trackedFile(cloud, 'journal/task-1.md', '# keep')
    await trackedFile(cloud, 'planner-rave.md', '# fork')
    await trackedFile(cloud, 'notes/old.md', '# old')
    await idbSet('meta', 'seeded:onedrive', 1)
    // Queued before the delete, as a slow backlog leaves them (no checksum yet).
    await idbSet('meta', 'pending:onedrive', ['planner-rave.md', 'notes/old.md'])
    cloud.files.delete('planner-rave.md')
    cloud.files.delete('notes/old.md')
    await cycle(['onedrive'])
    await cycle(['onedrive'])
    expect(cloud.writes).toEqual([])
    expect(cloud.files.has('planner-rave.md')).toBe(false)
    expect(cloud.files.has('notes/old.md')).toBe(false)
    expect((await readLocalSnapshot('planner-rave.md')).content).toBeNull()
    expect((await readLocalSnapshot('notes/old.md')).content).toBeNull()
    expect((await readLocalSnapshot('journal/task-1.md')).content).toBe('# keep')
  })

  it('still uploads a file edited locally after its last sync, even if the cloud deleted it', async () => {
    const cloud = clouds.get('onedrive')
    cloud.hashes = true
    for (const name of ['notes/a.md', 'notes/b.md']) await trackedFile(cloud, name, `# ${name}`)
    await idbSet('meta', 'seeded:onedrive', 1)
    await cycle(['onedrive'])
    expect(await idbGet('meta', 'rsum:onedrive:notes/a.md')).toBeTruthy()
    await saveLocalReplica('notes/a.md', '# edited offline')
    await enqueue('notes/a.md')
    cloud.files.delete('notes/a.md')
    await cycle(['onedrive'])
    expect(cloud.files.get('notes/a.md')).toBe('# edited offline')
  })

  it('never creates a legacy alternate board in a cloud that lacks it', async () => {
    const cloud = clouds.get('onedrive')
    await saveLocalReplica('planner-devbox.md', '# fork')
    await enqueue('planner-devbox.md')
    await cycle(['onedrive'])
    expect(cloud.files.has('planner-devbox.md')).toBe(false)
  })
})

describe('idle sync does no backup work (#789)', () => {
  it('does not rewrite board sidecars or files when nothing changed', async () => {
    const cloud = clouds.get('onedrive')
    await saveLocalReplica(PATH, fullBoard, { importing: true })
    await saveLocalReplica('journal/task-1.md', '# journal', { importing: true })
    await enqueue(PATH)
    await enqueue('journal/task-1.md')
    await cycle(['onedrive'])
    await cycle(['onedrive'])
    expect(statuses.at(-1).state).toBe('synced')
    cloud.writes.length = 0
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 3_600_000)
      await cycle(['onedrive'])
    }
    expect(cloud.writes).toEqual([])
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })
  })
})

describe('remote change probe (#789)', () => {
  async function connected(cloud) {
    cloud.log = []
    cloud.hashes = true
    for (const name of ['journal/task-1.md', 'journal/task-2.md']) {
      cloud.files.set(name, `# ${name}`)
    }
    await cycle(['onedrive'])
    await cycle(['onedrive'])
    expect(statuses.at(-1).state).toBe('synced')
    cloud.lists = 0
    cloud.reads.length = 0
    cloud.writes.length = 0
  }
  const external = (cloud, name, content) => {
    if (content == null) { cloud.files.delete(name); cloud.log.push(`${name.split('/').pop()}|deleted`) }
    else { cloud.files.set(name, content); cloud.mtimes = new Map([...(cloud.mtimes || []), [name, Date.now()]]); cloud.log.push(`${name.split('/').pop()}|${Date.now()}`) }
  }

  it('does no listing, download or upload on idle, reload or open cycles', async () => {
    const cloud = clouds.get('onedrive')
    await connected(cloud)
    statuses.length = 0
    for (let i = 0; i < 5; i++) await cycle(['onedrive'])
    expect(statuses.filter(status => status.state === 'syncing')).toEqual([])
    expect(cloud.lists).toBe(0)
    expect(cloud.reads).toEqual([])
    expect(cloud.writes).toEqual([])
    expect(statuses.at(-1)).toMatchObject({ state: 'synced', providers: { onedrive: { pending: 0 } } })
  })

  it("does not mistake this device's own upload for a remote change", async () => {
    const cloud = clouds.get('onedrive')
    await connected(cloud)
    await saveLocalReplica('journal/task-1.md', '# edited here')
    await enqueue('journal/task-1.md')
    await cycle(['onedrive'])
    expect(cloud.writes).toEqual(['journal/task-1.md'])
    await cycle(['onedrive'])
    expect(cloud.lists).toBe(0)
  })

  it('lists and pulls when another device edits or deletes a file', async () => {
    const cloud = clouds.get('onedrive')
    await connected(cloud)
    vi.setSystemTime(Date.now() + 1000)
    external(cloud, 'journal/task-1.md', '# from the laptop')
    await cycle(['onedrive'])
    expect(cloud.lists).toBe(1)
    expect((await readLocalSnapshot('journal/task-1.md')).content).toBe('# from the laptop')
    external(cloud, 'journal/task-2.md', null)
    await cycle(['onedrive'])
    expect((await readLocalSnapshot('journal/task-2.md')).content).toBeNull()
    await cycle(['onedrive'])
    expect(cloud.lists).toBe(2)
  })

  it('records why each cycle listed or skipped, for production diagnosis', async () => {
    const cloud = clouds.get('onedrive')
    await connected(cloud)
    await cycle(['onedrive'])
    expect(statuses.at(-1).providers.onedrive.lastCheck).toMatchObject({ mode: 'unchanged', worker: 'sync-4', uploaded: 0, downloaded: 0 })
    cloud.expireDelta = true
    await cycle(['onedrive'])
    expect(statuses.at(-1).providers.onedrive.lastCheck).toMatchObject({ mode: 'full', files: 2 })
    expect(statuses.at(-1).providers.onedrive.lastCheck.why).toContain('delta refused')
    const log = await idbGet('meta', 'cycle-log:onedrive')
    expect(log.map(entry => entry.mode).slice(-2)).toEqual(['unchanged', 'full'])
  })

  it('falls back to a full listing when the change link expires or the manifest is stale', async () => {
    const cloud = clouds.get('onedrive')
    await connected(cloud)
    cloud.expireDelta = true
    await cycle(['onedrive'])
    expect(cloud.lists).toBe(1)
    cloud.expireDelta = false
    await cycle(['onedrive'])
    await cycle(['onedrive'])
    expect(cloud.lists).toBe(2)
    vi.setSystemTime(Date.now() + 7 * 3600_000)
    await cycle(['onedrive'])
    expect(cloud.lists).toBe(3)
  })
})

describe('client version fence (#875)', () => {
  it('a client below the cloud\'s minimum sync level uploads nothing and says to reload', async () => {
    const cloud = clouds.get('onedrive')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    cloud.files.set('planner.md.sync.json', JSON.stringify({ version: 1, minClient: 99, updatedAt: 1, entries: {} }))
    await saveLocalReplica('planner-rave.md', '# fork')
    await saveLocalReplica('journal/task-1.md', '# journal')
    await enqueue('planner-rave.md')
    await enqueue('journal/task-1.md')
    await cycle(['onedrive'])
    expect(cloud.writes).toEqual([])
    expect(statuses.at(-1).providers.onedrive).toMatchObject({ state: 'error' })
    expect(statuses.at(-1).providers.onedrive.error).toContain('Reload Planner')
    log.mockRestore()
  })

  it('stamps its own level on the board sidecar it writes', async () => {
    const cloud = clouds.get('onedrive')
    await saveLocalReplica(PATH, fullBoard, { importing: true })
    await enqueue(PATH)
    await cycle(['onedrive'])
    expect(JSON.parse(cloud.files.get('planner.md.sync.json')).minClient).toBe(2)
  })
})
