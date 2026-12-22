import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetch, isRemoteChange, listFolderRecursive } from './oneDrive.js'

// Regression test for task #371: journals past Microsoft Graph's first
// `/children` page were silently dropped, so high-ID journals (e.g.
// task-370/371) never synced into the local mirror and never showed in the
// sidebar. `listFolderRecursive` must follow `@odata.nextLink` across pages.

const APPROOT = 'https://graph.microsoft.com/v1.0/me/drive/special/approot'

afterEach(() => {
  vi.restoreAllMocks()
})

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body }
}

describe('listFolderRecursive pagination', () => {
  it('follows @odata.nextLink so files past the first page are not dropped', async () => {
    // Root has one file + the journal folder. The journal folder is paginated:
    // page 1 carries an @odata.nextLink; page 2 holds the overflow journals.
    const page2Url = `${APPROOT}:/journal:/children?$select=name,lastModifiedDateTime,file,folder&$skiptoken=PAGE2`

    const fetchMock = vi.fn(async (url) => {
      const u = String(url)
      if (u === `${APPROOT}/children?$select=name,lastModifiedDateTime,file,folder`) {
        return jsonResponse({
          value: [
            { name: 'planner.md', file: {}, lastModifiedDateTime: '2026-01-01T00:00:00Z' },
            { name: 'journal', folder: { childCount: 4 } },
          ],
        })
      }
      if (u === `${APPROOT}:/journal:/children?$select=name,lastModifiedDateTime,file,folder`) {
        return jsonResponse({
          '@odata.nextLink': page2Url,
          value: [
            { name: 'task-1.md', file: {}, lastModifiedDateTime: '2026-01-02T00:00:00Z' },
            { name: 'task-367.md', file: {}, lastModifiedDateTime: '2026-07-01T00:00:00Z' },
          ],
        })
      }
      if (u === page2Url) {
        return jsonResponse({
          value: [
            { name: 'task-370.md', file: {}, lastModifiedDateTime: '2026-07-20T00:00:00Z' },
            { name: 'task-371.md', file: {}, lastModifiedDateTime: '2026-07-22T00:00:00Z' },
          ],
        })
      }
      throw new Error(`unexpected fetch: ${u}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const files = await listFolderRecursive('tok', '')
    const names = files.map(f => f.name).sort()

    expect(names).toEqual([
      'journal/task-1.md',
      'journal/task-367.md',
      'journal/task-370.md',
      'journal/task-371.md',
      'planner.md',
    ])
    // The overflow-page journals — the ones the bug used to hide — are present.
    expect(names).toContain('journal/task-370.md')
    expect(names).toContain('journal/task-371.md')
    // Root + journal page 1 + journal page 2 = 3 requests.
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('returns [] when the app folder does not exist yet (first-page 404)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await listFolderRecursive('tok', '')).toEqual([])
  })
})

describe('OneDrive listing and throttling (#789)', () => {
  const root = `${APPROOT}/children?$select=name,lastModifiedDateTime,file,folder`
  const folder = name => `${APPROOT}:/${name}:/children?$select=name,lastModifiedDateTime,file,folder`

  it('returns content hashes, skips dot-folders, and lists folders in parallel', async () => {
    let active = 0
    let peak = 0
    const tree = {
      [root]: [
        { name: 'planner.md', file: { hashes: { quickXorHash: 'QX==' } }, lastModifiedDateTime: '2026-01-01T00:00:00Z' },
        { name: '.playwright-mcp', folder: {} },
        ...['a', 'b', 'c', 'd'].map(name => ({ name, folder: {} })),
      ],
      ...Object.fromEntries(['a', 'b', 'c', 'd'].map(name => [folder(name), [
        { name: `${name}.md`, file: {}, lastModifiedDateTime: '2026-01-02T00:00:00Z' },
      ]])),
    }
    vi.stubGlobal('fetch', vi.fn(async url => {
      if (!tree[url]) throw new Error(`unexpected fetch: ${url}`)
      peak = Math.max(peak, ++active)
      await new Promise(r => setTimeout(r, 5))
      active--
      return jsonResponse({ value: tree[url] })
    }))
    const files = await listFolderRecursive('tok', '')
    expect(files.map(f => f.name).sort()).toEqual(['a/a.md', 'b/b.md', 'c/c.md', 'd/d.md', 'planner.md'])
    expect(files.find(f => f.name === 'planner.md').hashes).toEqual({ quickXor: 'QX==' })
    expect(peak).toBeGreaterThan(1)
  })

  it('absorbs a short Retry-After and surfaces a long one as a transient error', async () => {
    const throttled = seconds => ({ ok: false, status: 429, headers: { get: h => h === 'Retry-After' ? String(seconds) : null } })
    const sleep = vi.fn(async () => {})
    const calls = [throttled(2), jsonResponse({ value: [] })]
    vi.stubGlobal('fetch', vi.fn(async () => calls.shift()))
    expect((await fetch('u', {}, { sleep })).status).toBe(200)
    expect(sleep).toHaveBeenCalledWith(2000)

    vi.stubGlobal('fetch', vi.fn(async () => throttled(90)))
    await expect(fetch('u', {}, { sleep })).rejects.toMatchObject({ transient: true, retryAfterMs: 90_000 })
  })
})

describe('OneDrive change probe classification (#789)', () => {
  const at = '2026-12-22T22:22:00Z'
  const ms = Date.parse(at)
  it('ignores folder bookkeeping, tool output and this device\'s own writes', () => {
    const skip = new Set([`planner.md.sync.json|${ms}`, 'old.md|deleted'])
    expect(isRemoteChange({ root: {}, folder: {} }, skip)).toBe(false)
    expect(isRemoteChange({ name: 'journal', folder: {} }, skip)).toBe(false)
    expect(isRemoteChange({ name: 'console.log', file: {}, parentReference: { path: '/drive/root:/Apps/Focus Planner/.playwright-mcp' } }, skip)).toBe(false)
    expect(isRemoteChange({ name: 'planner.md.sync.json', file: {}, lastModifiedDateTime: at }, skip)).toBe(false)
    expect(isRemoteChange({ name: 'old.md', deleted: {} }, skip)).toBe(false)
  })
  it('reports edits, deletions and folder removals from elsewhere', () => {
    const skip = new Set()
    expect(isRemoteChange({ name: 'planner-rave.md', file: {}, lastModifiedDateTime: at }, skip)).toBe(true)
    expect(isRemoteChange({ name: 'task-1.md', deleted: {} }, skip)).toBe(true)
    expect(isRemoteChange({ deleted: {} }, skip)).toBe(true)
    expect(isRemoteChange({ name: 'Career', folder: {}, deleted: {} }, skip)).toBe(true)
  })
})
