// #826: a local write must never be undone by the mirror→active replay. engine.writeFile writes the
// active store and then the mirror; a replay landing between the two used to see active ≠ mirror
// and copy the OLD mirror content back over the new file (a task added right after load vanished).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const meta = new Map()
vi.mock('./idb.js', () => ({
  idbGet: async (_store, k) => meta.get(k),
  idbSet: async (_store, k, v) => { meta.set(k, v) },
  idbKeys: async () => [...meta.keys()],
  idbDel: async (_store, k) => { meta.delete(k) },
  idbCompareAndSet: async (_store, expected, writes) => {
    if (expected.some(([k, v]) => JSON.stringify(meta.get(k)) !== JSON.stringify(v))) return false
    for (const [k, v] of writes) meta.set(k, v)
    return true
  },
}))
const queued = []
vi.mock('./queue.js', () => ({ enqueue: async (n) => { queued.push(n) }, peekAll: async () => [] }))
vi.mock('./auth/tokenStore.js', () => ({ getTokens: async () => null, clearTokens: async () => {} }))

const { createSyncEngine } = await import('./engine.js')

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

function adapter() {
  const files = new Map()
  const a = {
    files,
    gate: null,
    async init() { return true },
    async readFile(n) { return files.get(n) ?? '' },
    async writeFile(n, c) {
      files.set(n, c)
      if (a.gate) await a.gate.promise // the window between the active write and the mirror write
      return { mtime: Date.now() }
    },
    async deleteFile(n) { files.delete(n) },
    async listFiles() { return [...files.keys()] },
    async getFolderName() { return 'test' },
  }
  return a
}

describe('engine: local writes and the mirror replay share one lane (#826)', () => {
  beforeEach(() => {
    meta.clear()
    queued.length = 0
    vi.useFakeTimers()
    vi.stubGlobal('BroadcastChannel', undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('creates the first file in a local folder but never writes through a failed permission check', async () => {
    const local = adapter()
    const engine = createSyncEngine({ localAdapter: local, providers: [], redirectUri: '' })
    await engine.initLocal()
    const path = 'focus/sessions/first.json'
    vi.spyOn(local, 'readFile')
      .mockRejectedValueOnce(new DOMException('Missing folder', 'NotFoundError'))
      .mockRejectedValueOnce(new DOMException('Access denied', 'NotAllowedError'))

    await engine.writeFile(path, 'first session')
    await expect(engine.writeFile(path, 'replacement')).rejects.toThrow('Access denied')
    expect(local.files.get(path)).toBe('first session')
    expect(meta.get(`local:${path}`).content).toBe('first session')
    expect(queued).toEqual([path])
  })

  it('continues a budget-limited batch without waiting for browser Background Sync scheduling', async () => {
    let channel
    vi.stubGlobal('BroadcastChannel', class { constructor() { channel = this } })
    const postMessage = vi.fn()
    vi.stubGlobal('navigator', { serviceWorker: {
      addEventListener() {},
      getRegistrations: async () => [{ scope: 'https://planner.test/folder-sync/', active: { postMessage } }],
    } })
    vi.stubGlobal('localStorage', { getItem: () => '["onedrive"]' })
    const engine = createSyncEngine({ localAdapter: adapter(), providers: [{ id: 'onedrive', clientId: 'test' }], redirectUri: '' })
    await engine.initLocal()
    await vi.advanceTimersByTimeAsync(900)
    postMessage.mockClear()
    channel.onmessage({ data: { type: 'status', status: {
      state: 'syncing', lastSync: 1, providers: { onedrive: { connected: true, state: 'syncing', pending: 814 } },
    } } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(postMessage).toHaveBeenCalledWith({ type: 'sync', reason: 'pending', providers: [{ id: 'onedrive', clientId: 'test' }] })
    postMessage.mockClear()
    channel.onmessage({ data: { type: 'status', status: { state: 'syncing', lastSync: 2 } } })
    channel.onmessage({ data: { type: 'status', status: { state: 'synced', lastSync: 3 } } })
    await vi.advanceTimersByTimeAsync(2000)
    expect(postMessage).not.toHaveBeenCalled()
    channel.onmessage({ data: { type: 'status', status: { state: 'error', lastSync: 4, error: 'rate limited' } } })
    await vi.advanceTimersByTimeAsync(2000)
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('updates a sync worker left over from an earlier deploy as soon as it reports (#789)', async () => {
    let channel
    vi.stubGlobal('BroadcastChannel', class { constructor() { channel = this } })
    const update = vi.fn(async () => {})
    vi.stubGlobal('navigator', { serviceWorker: {
      addEventListener() {},
      getRegistrations: async () => [{ scope: 'https://planner.test/folder-sync/', active: { postMessage() {} }, update }],
    } })
    vi.stubGlobal('localStorage', { getItem: () => '["onedrive"]' })
    const { WORKER_VERSION } = await import('./workerVersion.js')
    createSyncEngine({ localAdapter: adapter(), providers: [{ id: 'onedrive', clientId: 'test' }], redirectUri: '' })
    channel.onmessage({ data: { type: 'status', status: { state: 'synced', lastSync: 1, worker: WORKER_VERSION } } })
    await vi.advanceTimersByTimeAsync(10)
    expect(update).not.toHaveBeenCalled()
    // Workers before the version stamp send no `worker` at all.
    channel.onmessage({ data: { type: 'status', status: { state: 'syncing', lastSync: 2 } } })
    channel.onmessage({ data: { type: 'status', status: { state: 'syncing', lastSync: 3 } } })
    await vi.advanceTimersByTimeAsync(10)
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('a replay that fires mid-write cannot restore the old content', async () => {
    const local = adapter()
    local.files.set('planner.md', 'OLD')
    meta.set('local:planner.md', { content: 'OLD', mtime: 1 })
    const engine = createSyncEngine({ localAdapter: local, providers: [], redirectUri: 'http://x/' })

    local.gate = deferred()
    const write = engine.writeFile('planner.md', 'NEW')
    await vi.advanceTimersByTimeAsync(900) // the startup replay fires while the write is half done
    local.gate.resolve()
    local.gate = null
    await write
    await vi.advanceTimersByTimeAsync(100)

    expect(local.files.get('planner.md')).toBe('NEW')
    expect(meta.get('local:planner.md').content).toBe('NEW')
  })

  it('the replay still repairs a file the mirror has and the active store lost', async () => {
    const local = adapter()
    meta.set('local:journal/task-1.md', { content: 'pulled', mtime: 1 })
    createSyncEngine({ localAdapter: local, providers: [], redirectUri: 'http://x/' })
    await vi.advanceTimersByTimeAsync(900)
    expect(local.files.get('journal/task-1.md')).toBe('pulled')
  })

  it('a delete is not resurrected by a replay that fires mid-delete', async () => {
    const local = adapter()
    local.files.set('journal/task-2.md', 'x')
    meta.set('local:journal/task-2.md', { content: 'x', mtime: 1 })
    const engine = createSyncEngine({ localAdapter: local, providers: [], redirectUri: 'http://x/' })
    const gate = deferred()
    const del = local.deleteFile.bind(local)
    local.deleteFile = async (n) => { await del(n); await gate.promise }
    const p = engine.deleteFile('journal/task-2.md')
    await vi.advanceTimersByTimeAsync(900)
    gate.resolve()
    await p
    await vi.advanceTimersByTimeAsync(100)
    expect(local.files.has('journal/task-2.md')).toBe(false)
    expect(meta.get('local:journal/task-2.md').deleted).toBe(true)
  })

  it('does not replay an empty old mirror before the existing device board has been imported', async () => {
    const board = '## Today\n\n| ID | Task |\n|---|---|\n| 1 | Recovered |\n'
    const local = adapter()
    local.files.set('planner.md', board)
    meta.set('local:planner.md', { content: '', mtime: 1 })
    const engine = createSyncEngine({ localAdapter: local, providers: [], deferLocalInit: true, redirectUri: '' })
    await vi.advanceTimersByTimeAsync(900)
    expect(local.files.get('planner.md')).toBe(board)
    await engine.initLocal()
    await vi.advanceTimersByTimeAsync(100)
    expect(local.files.get('planner.md')).toBe(board)
    expect(meta.get('local:planner.md').content).toBe(board)
  })

  it('preserves an external edit made after startup instead of replaying the old mirror', async () => {
    const local = adapter()
    local.files.set('journal/task-1.md', 'OLD')
    const engine = createSyncEngine({ localAdapter: local, providers: [], deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    local.files.set('journal/task-1.md', 'External agent note')
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await vi.advanceTimersByTimeAsync(900)
    expect(local.files.get('journal/task-1.md')).toBe('External agent note')
    expect(meta.get('local:journal/task-1.md').content).toBe('External agent note')
    const conflictKey = [...meta.keys()].find(key => key.startsWith('local:sync-conflicts/'))
    expect(meta.get(conflictKey).content).toBe('OLD')
    log.mockRestore()
  })

  it('still replays a missed remote update when the active copy matches its last-applied baseline', async () => {
    const local = adapter()
    local.files.set('journal/task-1.md', 'OLD')
    const engine = createSyncEngine({ localAdapter: local, providers: [], deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    meta.set('local:journal/task-1.md', { content: 'Remote update', mtime: 2 })
    await vi.advanceTimersByTimeAsync(900)
    expect(local.files.get('journal/task-1.md')).toBe('Remote update')
    expect(meta.get('applied:journal/task-1.md').content).toBe('Remote update')
  })
  it('drops a cached file the worker deleted remotely while no window was open, without re-importing it (#875)', async () => {
    const local = adapter()
    local.files.set('planner-rave.md', 'stale fork')
    local.files.set('journal/task-1.md', 'kept')
    const engine = createSyncEngine({ localAdapter: local, providers: [], deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    await vi.advanceTimersByTimeAsync(900)
    queued.length = 0
    meta.set('local:planner-rave.md', { deleted: true, mtime: 2 })

    const reloaded = createSyncEngine({ localAdapter: local, providers: [], deferLocalInit: true, redirectUri: '' })
    await reloaded.initLocal()
    await vi.advanceTimersByTimeAsync(900)

    expect(local.files.has('planner-rave.md')).toBe(false)
    expect(local.files.get('journal/task-1.md')).toBe('kept')
    expect(meta.get('local:planner-rave.md').deleted).toBe(true)
    expect(queued).not.toContain('planner-rave.md')
  })
  it('opening (reading) files queues no backup work (#789)', async () => {
    const local = adapter()
    local.files.set('journal/task-1.md', '# journal')
    const engine = createSyncEngine({ localAdapter: local, providers: [], deferLocalInit: true, redirectUri: '' })
    await engine.initLocal()
    await vi.advanceTimersByTimeAsync(900)
    queued.length = 0
    for (let i = 0; i < 3; i++) expect(await engine.readFile('journal/task-1.md')).toBe('# journal')
    await vi.advanceTimersByTimeAsync(900)
    expect(queued).toEqual([])
  })
})
