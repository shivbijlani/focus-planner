// Prod-like sync benchmark (#789). Runs the real service worker and the real
// OneDrive provider against a simulated Microsoft Graph with request latency,
// over a 1,212-file folder shaped like the one measured in #789.
//
//   SYNC_BENCH=1 npx vitest run packages/folder-sync/src/sync.bench.test.js
//
// Seconds = CPU time measured with zero network latency, plus a network model:
// each request costs its Graph latency below, with listing and downloads
// spread across the code's parallel lanes (SYNC_BENCH_LANES).
import 'fake-indexeddb/auto'
import { describe, it, vi } from 'vitest'
import { idbDel, idbKeys } from './idb.js'
import { setTokens } from './auth/tokenStore.js'
import { enqueue } from './queue.js'
import { saveLocalReplica } from './localReplica.js'

const APPROOT = 'https://graph.microsoft.com/v1.0/me/drive/special/approot'
// Simulated Graph latency in ms: a /children page, a content GET, a PUT, a DELETE.
const LATENCY = { list: 150, delta: 150, read: 600, write: 500, remove: 300 }

function quickXor(bytes) {
  const out = new Uint8Array(20)
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (!b) continue
    const pos = (i * 11) % 160
    for (let bit = 0; bit < 8; bit++) if ((b >> bit) & 1) { const p = (pos + bit) % 160; out[p >> 3] ^= 1 << (p & 7) }
  }
  let len = BigInt(bytes.length)
  for (let i = 0; i < 8; i++) { out[12 + i] ^= Number(len & 0xffn); len >>= 8n }
  return btoa(String.fromCharCode(...out))
}

function dataset() {
  const files = new Map()
  const rows = n => '## Today\n\n| ID | Task |\n|---|---|\n' + Array.from({ length: n }, (_, i) => `| ${i + 1} | Task ${i + 1} |`).join('\n') + '\n'
  files.set('planner.md', rows(150))
  files.set('planner-completed.md', rows(400))
  for (let i = 1; i <= 480; i++) files.set(`journal/task-${i}.md`, `# Task ${i}\n\n` + 'Note line.\n'.repeat(120))
  for (let i = 1; i <= 150; i++) files.set(`journal/paper/task-${i}.html`, '<p>' + 'x'.repeat(60_000) + '</p>')
  for (let i = 1; i <= 420; i++) files.set(`.playwright-mcp/console-${i}.log`, 'log line\n'.repeat(200))
  for (let i = 1; i <= 60; i++) files.set(`sync-conflicts/journal/task-${i}.md.${i}.md`, `# conflict ${i}`)
  files.set('planner-rave.md', rows(20))
  for (const d of ['a', 'b', 'c', 'd', 'e']) for (let i = 1; i <= 10; i++) files.set(`docs/${d}/doc-${i}.md`, `# Doc ${d}${i}\n`.repeat(50))
  for (let i = 1; i <= 49; i++) files.set(i <= 10 ? `Career/note-${i}.md` : `note-${i}.md`, `# Note ${i}`)
  return files
}

function graph(latencyScale) {
  const hashOf = content => quickXor(new TextEncoder().encode(content))
  const store = new Map([...dataset()].map(([name, content]) => [name, { content, mtime: 1_700_000_000_000, hash: hashOf(content) }]))
  const log = []
  const touch = (name, rec) => log.push(rec
    ? { name: name.split('/').pop(), file: {}, lastModifiedDateTime: new Date(rec.mtime).toISOString(), parentReference: { path: `/drive/root:/Apps/Focus Planner/${name.split('/').slice(0, -1).join('/')}` } }
    : { name: name.split('/').pop(), deleted: {} })
  const counts = { list: 0, delta: 0, read: 0, write: 0, remove: 0 }
  const wait = kind => { counts[kind]++; const ms = LATENCY[kind] * latencyScale; return ms ? new Promise(r => setTimeout(r, ms)) : null }
  const json = body => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => body })
  const item = (name, rec) => ({
    name: name.split('/').pop(),
    lastModifiedDateTime: new Date(rec.mtime).toISOString(),
    file: { hashes: { quickXorHash: rec.hash } },
  })
  async function fetch(url, init = {}) {
    const u = decodeURIComponent(String(url))
    const delta = u.match(/approot\/delta\?token=(\w+)/)
    if (delta) {
      await wait('delta')
      const from = delta[1] === 'latest' ? log.length : Number(delta[1])
      return json({ value: log.slice(from), '@odata.deltaLink': `${APPROOT}/delta?token=${log.length}` })
    }
    const children = u.match(/approot(?::\/(.*?):)?\/children\?[^&]*(?:&page=(\d+))?/)
    if (children) {
      await wait('list')
      const prefix = children[1] ? `${children[1]}/` : ''
      const page = Number(children[2] || 0)
      const entries = new Map()
      for (const [name, rec] of store) {
        if (!name.startsWith(prefix)) continue
        const rest = name.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash < 0) entries.set(rest, item(name, rec))
        else entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), folder: {} })
      }
      const all = [...entries.values()]
      const value = all.slice(page * 200, page * 200 + 200)
      const next = all.length > (page + 1) * 200 ? `${String(url).split('&page=')[0]}&page=${page + 1}` : undefined
      return json({ value, '@odata.nextLink': next })
    }
    const content = u.match(/approot:\/(.*):\/content$/)
    if (content) {
      const name = content[1]
      if ((init.method || 'GET') === 'PUT') {
        await wait('write')
        const rec = { content: init.body, mtime: Date.now(), hash: hashOf(init.body) }
        store.set(name, rec)
        touch(name, rec)
        return json({ lastModifiedDateTime: new Date(rec.mtime).toISOString(), file: item(name, rec).file })
      }
      await wait('read')
      const rec = store.get(name)
      return rec ? { ok: true, status: 200, text: async () => rec.content } : { ok: false, status: 404 }
    }
    const del = u.match(/approot:\/(.*)$/)
    if (del && init.method === 'DELETE') { await wait('remove'); store.delete(del[1]); touch(del[1], null); return { ok: true, status: 204 } }
    throw new Error(`unexpected request ${u}`)
  }
  return { store, counts, fetch, touch }
}

async function freshWorker(fetch) {
  const statuses = []
  const events = new Map()
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('BroadcastChannel', class { postMessage(m) { statuses.push(m.status) } close() {} })
  vi.stubGlobal('self', {
    navigator: { onLine: true },
    addEventListener: (type, fn) => events.set(type, fn),
    clients: { claim: async () => {}, matchAll: async () => [] },
    registration: {},
    skipWaiting: async () => {},
  })
  vi.resetModules()
  await import('./sw.js')
  const cycle = async () => {
    let work
    events.get('message')({ data: { type: 'sync', providers: [{ id: 'onedrive', clientId: 'bench' }], reason: 'bench' }, waitUntil: p => { work = p } })
    await work
  }
  return { statuses, cycle }
}

async function untilSynced(worker, counts) {
  const before = { ...counts }
  const started = performance.now()
  let cycles = 0
  do { await worker.cycle(); cycles++ } while (worker.statuses.at(-1)?.state === 'syncing' && cycles < 60)
  const ms = performance.now() - started
  const delta = Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v - before[k]]))
  return { ms, cycles, state: worker.statuses.at(-1)?.state, requests: delta }
}

async function runScenarios(latencyScale) {
  for (const store of ['meta', 'queue', 'tokens']) for (const key of await idbKeys(store)) await idbDel(store, key)
  await setTokens('onedrive', { accessToken: 'bench', expiresAt: Date.now() + 86_400_000 })
  const g = graph(latencyScale)
  const worker = await freshWorker(g.fetch)
  const out = {}
  out['cold restore (new browser, 1,212 files)'] = await untilSynced(worker, g.counts)
  out['idle reload (nothing changed)'] = await untilSynced(worker, g.counts)
  {
    const runs = []
    for (let i = 0; i < 5; i++) runs.push(await untilSynced(worker, g.counts))
    out['open a journal x5 (visibility nudges, nothing changed)'] = {
      ms: runs.reduce((t, r) => t + r.ms, 0), cycles: 5, state: runs.at(-1).state,
      requests: Object.fromEntries(Object.keys(g.counts).map(k => [k, runs.reduce((t, r) => t + r.requests[k], 0)])),
    }
  }
  await saveLocalReplica('journal/task-1.md', '# Task 1\n\nEdited.\n')
  await enqueue('journal/task-1.md')
  out['one journal edited'] = await untilSynced(worker, g.counts)
  for (const key of await idbKeys('meta')) if (String(key).startsWith('rsum:')) await idbDel('meta', key)
  for (let i = 2; i <= 301; i++) await enqueue(`journal/task-${i}.md`)
  out['reload re-queues 300 unchanged files (no stored checksums)'] = await untilSynced(worker, g.counts)
  for (let i = 1; i <= 300; i++) {
    const rec = g.store.get(`journal/task-${i}.md`)
    rec.mtime = Date.now()
    g.touch(`journal/task-${i}.md`, rec)
  }
  out['cloud touched 300 files without changing them'] = await untilSynced(worker, g.counts)
  g.store.delete('planner-rave.md')
  g.touch('planner-rave.md', null)
  out['another device deletes a file'] = await untilSynced(worker, g.counts)
  vi.unstubAllGlobals()
  return out
}

// Lanes the code under test uses for listing and downloads (this branch: 6;
// main before #789: 1, it awaited each request in turn).
const LANES = Number(globalThis.process?.env?.SYNC_BENCH_LANES || 6)

describe.runIf(globalThis.process?.env?.SYNC_BENCH)('sync benchmark (#789)', () => {
  it('measures prod-like sync scenarios', async () => {
    const cpu = await runScenarios(0)
    const rows = Object.keys(cpu).map(name => {
      const r = cpu[name].requests
      const networkMs = (r.list * LATENCY.list + r.read * LATENCY.read) / LANES +
        r.delta * LATENCY.delta + r.write * LATENCY.write + r.remove * LATENCY.remove
      return {
        scenario: name,
        seconds: Number(((cpu[name].ms + networkMs) / 1000).toFixed(1)),
        cpuSeconds: Number((cpu[name].ms / 1000).toFixed(1)),
        cycles: cpu[name].cycles,
        state: cpu[name].state,
        ...r,
      }
    })
    console.log('SYNC_BENCH ' + JSON.stringify(rows))
  }, 600_000)
})
